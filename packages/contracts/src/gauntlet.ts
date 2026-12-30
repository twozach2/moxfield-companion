import { z } from 'zod';
import { deckDiffReportSchema } from './reports.js';
import {
  GAUNTLET_BENCHMARK_REPORT_VERSION,
  GAUNTLET_COMPARE_REPORT_VERSION,
  GAUNTLET_EVIDENCE_REPORT_VERSION,
  GAUNTLET_STANDINGS_REPORT_VERSION,
  GAUNTLET_STATUS_LIST_REPORT_VERSION,
  GAUNTLET_STATUS_REPORT_VERSION,
  REPORT_SCHEMA_VERSION,
} from './version.js';

/**
 * Gauntlet wire contracts. Bump affected report versions when strict readers
 * would observe shape or semantic changes; leave unrelated reports alone.
 * Null provenance is unknown, never a wildcard for pooling evidence.
 */

const forgeFocalDecisionSchema = z.strictObject({
  planId: z.string(),
  kind: z.string(),
  card: z.string(),
});

const forgeProgressPosition = {
  turn: z.number().int().nonnegative(),
  phase: z.string().optional(),
};

const forgeSetupChecksSchema = z
  .array(
    z.strictObject({
      ...forgeProgressPosition,
      planId: z.string().min(1),
      stage: z.enum(['DEPLOY', 'TUTOR', 'FUND', 'PLAN', 'EXECUTE']),
      status: z.enum([
        'MISSING_PIECE',
        'BLOCKED',
        'NO_TARGET',
        'NO_ENGINE_ANCHOR',
        'MULTIPLE_MISSING_ENGINE_PIECES',
        'NO_LEGAL_ACTION',
        'OFFERED',
        'PARTIAL_OFFERED',
        'SEED_OFFERED',
        'ENGINE_OFFERED',
        'ENGINE_SEED_OFFERED',
        'GRAVEYARD_CAST_OFFERED',
        'TARGET_UNAVAILABLE',
        'TARGET_SELECTED',
        'PARTIAL_TARGET_SELECTED',
        'SEED_TARGET_SELECTED',
        'ENGINE_TARGET_SELECTED',
        'ENGINE_SEED_TARGET_SELECTED',
        'UNSUPPORTED_COST_MODIFIER',
        'UNSUPPORTED_MANA_POOL',
        'ENGINE_ACTION_UNAVAILABLE',
        'PAYOFF_ACTION_UNAVAILABLE',
        'NO_LETHAL_TARGET',
        'PRODUCER_TAPPED',
        'PRE_UNTAP_UNPAYABLE',
        'PAYOFF_ALREADY_PAYABLE',
        'INSUFFICIENT_PROJECTED_MANA',
        'PLAN_INVALIDATED',
        'STACK_INTERRUPTED',
        'PLAN_SEEK',
        'PLAN_RECOVER',
        'PLAN_DEPLOY',
        'PLAN_READY',
        'PLAN_RESTRICTED',
        'PLAN_INACCESSIBLE',
        'PLAN_NO_ANCHOR',
        'PLAN_SUPERSEDED',
        'PERSIST_COUNTER_PRESENT',
        'DRAW_SOURCE_OFFERED',
        'DRAW_SOURCE_SELECTED',
      ]),
      card: z.string().min(1).optional(),
    }),
  )
  .max(72)
  .optional();

const forgeEngineExitsSchema = z
  .array(
    z.strictObject({
      ...forgeProgressPosition,
      card: z.string().min(1),
      to: z.string().min(1).optional(),
      resolvingCard: z.string().min(1).optional(),
    }),
  )
  .max(16)
  .optional();

const forgePilotActionSchema = z.strictObject({
  ...forgeProgressPosition,
  decision: forgeFocalDecisionSchema,
});

const forgeRecastRejectionsSchema = z
  .array(
    z.strictObject({
      ...forgeProgressPosition,
      planId: z.string().min(1),
      kind: z.enum([
        'CAST_RESTRICTION',
        'MISSING_ENGINE_PIECE',
        'MISSING_PAYOFF',
        'INACTIVE_ENGINE',
        'UNSUPPORTED_FINISH',
        'RECAST_NOT_FREE',
        'RECAST_UNAVAILABLE',
        'DRAW_UNAVAILABLE',
        'DRAW_BUDGET_EXHAUSTED',
        'NO_LETHAL_TABLE_TARGETS',
        'SHOT_BUDGET_EXHAUSTED',
        'INSUFFICIENT_TABLE_LIFE',
        'UNAVAILABLE_ACCESS',
        'UNPAYABLE_ACCESS',
        'STOCK_ACTION_PREFERRED',
      ]),
      card: z.string().min(1),
    }),
  )
  .max(24)
  .optional();

export const forgeFocalProgressSchema = z.strictObject({
  ...forgeProgressPosition,
  activePlayer: z.string().optional(),
  priorityPlayer: z.string().optional(),
  stackEventsThisPhase: z.number().int().nonnegative(),
  setup: forgeSetupChecksSchema,
  engineExits: forgeEngineExitsSchema,
  lastStackAction: z
    .strictObject({
      ...forgeProgressPosition,
      kind: z.enum(['cast', 'stacked', 'resolved', 'fizzled']),
      card: z.string(),
    })
    .optional(),
  lastPilotAction: forgePilotActionSchema.optional(),
  verifiedActions: z.array(forgePilotActionSchema).max(24).optional(),
  recastRejections: forgeRecastRejectionsSchema,
  // Already-pinned launchers emit just the last blocker in watchdog progress.
  lastRecastBlocker: z
    .strictObject({
      ...forgeProgressPosition,
      planId: z.string(),
      kind: z.enum(['CAST_RESTRICTION', 'MISSING_PIECE']),
      card: z.string(),
    })
    .optional(),
});

export const forgeFocalResultSchema = z.strictObject({
  focalSeat: z.number().int().min(1).max(4),
  arm: z.enum(['stock', 'custom']),
  policy: z.enum([
    'forge-default',
    'reviewed-combo-plans-v3',
    'mana-loop-reducers-v8',
    'library-recast-v7',
    'mana-and-recast-v8',
    'persist-mill-v9',
    'persist-assembly-v10',
    'life-recast-payoff-v11',
    'sacrifice-drain-v12',
    'native-payoff-v13',
    'life-recast-tutors-v14',
    'life-recast-retention-v15',
    'life-recast-cleanup-v16',
    'life-recast-top-search-v17',
    'life-recast-top-tutor-v18',
    'shared-combo-setup-v19',
    'mana-engine-first-v20',
    'mana-engine-tutors-v21',
    'mana-engine-seed-v22',
    'mana-engine-retention-v23',
    'mana-engine-recovery-v24',
    'mana-engine-ruins-upkeep-v25',
    'mana-engine-combat-retention-v26',
    'mana-loop-cost-scope-v27',
    'shared-plan-coordinator-v28',
    'shared-plan-legal-move-v29',
    'shared-plan-payoff-recovery-v30',
    'shared-plan-payoff-conversion-v31',
    'shared-partial-assembly-v32',
    'shared-native-continuation-v33',
    'shared-persist-revalidation-v34',
    'shared-persist-start-eligibility-v35',
    'shared-persist-graveyard-casting-v36',
    'shared-draw-access-v37',
    'shared-early-draw-access-v38',
    'shared-pre-draw-tutors-v39',
    'shared-native-search-v40',
    'shared-observed-recast-v41',
    'shared-payoff-and-recast-v42',
    'shared-revealed-access-v43',
    'shared-piece-retention-v44',
    'shared-terminal-pod-v45',
    'stock-first-persist-v46',
    'stock-first-finish-v47',
    'stock-first-mana-v48',
    'stock-first-mana-tutor-v49',
    'stock-first-recast-tutor-v50',
    'stock-first-funded-persist-v51',
    'stock-first-persist-commander-v52',
    'stock-first-persist-native-v53',
    'stock-first-persist-draw-v54',
    'stock-first-persist-return-swing-v55',
    'stock-first-persist-blocker-first-v56',
    'stock-first-recast-finish-v57',
    'stock-first-recast-development-v58',
  ]),
  outcome: z.enum(['win', 'loss', 'draw']),
  winnerSeat: z.number().int().min(0).max(4),
  turns: z.number().int().nonnegative(),
  oracleWin: z.boolean(),
  plans: z.array(z.string().min(1)).max(18),
  decisions: z.array(forgeFocalDecisionSchema),
  setup: forgeSetupChecksSchema,
  engineExits: forgeEngineExitsSchema,
  recastRejections: forgeRecastRejectionsSchema,
});

/** Shared schema version for gauntlet manifests (GAUNTLET-PLAN.md §6.1). */
export const PACK_SCHEMA_VERSION = 1;

/** The six benchmark archetypes plus the mixed-table scenario class
 * (GAUNTLET-PLAN.md §5.2; table pods draw one opponent per archetype
 * family so decks are tested at realistic Commander tables, not just
 * single-archetype pressure pods). */
export const GAUNTLET_ARCHETYPES = [
  'aggro',
  'midrange',
  'control',
  'combo',
  'stax',
  'graveyard',
  'table',
] as const;

export const gauntletArchetypeSchema = z.enum(GAUNTLET_ARCHETYPES);

/**
 * Seat policy applied to every trial: deck order rotates across trials so no
 * deck systematically holds the advantage seat. `balanced-24-v1` covers all
 * 4! permutations in a 24-game cycle keyed by batch ordinal (GAUNTLET-PLAN.md
 * §6.1); `trial-balanced-24-v2` keys the same cycle by unique trial slot so
 * the rotation survives batching, restarts, and extension (remediation
 * brief §3.2). v2 runs are certified; v1 runs are historical pilot data.
 */
export const gauntletSeatPolicySchema = z.enum(['balanced-24-v1', 'trial-balanced-24-v2']);

/**
 * The effective collection mode a report displays for one experiment:
 * `qualified` (admitted under the readiness/preflight gates) or
 * `exploratory` (visibly preliminary, never qualification evidence).
 * Legacy experiments created before collection modes existed read as
 * `ledger-era` — their historical labels remain history, not pilot
 * qualification — and an unrecognized stored value reads as `unknown`
 * rather than being silently relabeled.
 */
export const gauntletEffectiveCollectionModeSchema = z.enum([
  'qualified',
  'exploratory',
  'ledger-era',
  'unknown',
]);
export type GauntletEffectiveCollectionMode = z.infer<typeof gauntletEffectiveCollectionModeSchema>;

/** Terminal game classes (GAUNTLET-PLAN.md §5.6); kept separate, never merged. */
export const gauntletOutcomeSchema = z.enum(['win', 'loss', 'draw', 'timeout', 'error']);

export const snapshotRefSchema = z.strictObject({
  deckId: z.string().min(1),
  revisionId: z.string().min(1),
  functionalHash: z.string().regex(/^[0-9a-f]{64}$/),
});

export const gauntletScenarioManifestSchema = z.strictObject({
  slug: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  archetype: gauntletArchetypeSchema,
  /** Exactly three opponent decks per scenario; the focal deck is the fourth seat. */
  opponents: z.array(snapshotRefSchema).length(3),
});

export const gauntletPackManifestSchema = z.strictObject({
  schemaVersion: z.literal(PACK_SCHEMA_VERSION),
  packId: z.string().min(1),
  name: z.string().min(1),
  /**
   * The official Commander bracket (numeric definitions live in the dated
   * ruleset) this pack's opponents are tuned for. Benchmarks refuse to run
   * decks outside this bracket unless explicitly overridden: a Bracket 3
   * deck measured against a cEDH-speed pod produces inflated losses that
   * say nothing about the deck (GAUNTLET-PLAN.md §2.2).
   */
  bracket: z.number().int().min(1).max(5),
  seatPolicy: gauntletSeatPolicySchema,
  scenarios: z.array(gauntletScenarioManifestSchema).min(1),
});

export type GauntletPackManifest = z.infer<typeof gauntletPackManifestSchema>;
export type GauntletScenarioManifest = z.infer<typeof gauntletScenarioManifestSchema>;
export type GauntletOutcome = z.infer<typeof gauntletOutcomeSchema>;
export type GauntletArchetype = z.infer<typeof gauntletArchetypeSchema>;
export type SnapshotRef = z.infer<typeof snapshotRefSchema>;
export type GauntletPackSummary = z.infer<typeof gauntletPackSummarySchema>;
export type GauntletPacksListReport = z.infer<typeof gauntletPacksListReportSchema>;
export type GauntletDoctorReport = z.infer<typeof gauntletDoctorReportSchema>;
export type GauntletArchetypeSummary = z.infer<typeof gauntletArchetypeSummarySchema>;
export type GauntletBenchmarkReport = z.infer<typeof gauntletBenchmarkReportSchema>;
export type StandingTally = z.infer<typeof standingTallySchema>;
export type DeckStanding = z.infer<typeof deckStandingSchema>;
export type GauntletStandingsReport = z.infer<typeof gauntletStandingsReportSchema>;
export type DeckMatchup = z.infer<typeof deckMatchupSchema>;
export type GauntletStatusSummary = z.infer<typeof gauntletStatusSummarySchema>;
export type GauntletStatusListReport = z.infer<typeof gauntletStatusListReportSchema>;
export type GauntletStatusDetailReport = z.infer<typeof gauntletStatusDetailReportSchema>;
export type DeckEvidenceExperiment = z.infer<typeof deckEvidenceExperimentSchema>;
export type GauntletEvidenceReport = z.infer<typeof gauntletEvidenceReportSchema>;
export type GauntletComparisonCoverage = z.infer<typeof gauntletComparisonCoverageSchema>;
export type GauntletCompareReport = z.infer<typeof gauntletCompareReportSchema>;

export const gauntletPackSummarySchema = z.strictObject({
  packId: z.string().min(1),
  name: z.string().min(1),
  digest: z.string().min(1),
  scenarioCount: z.number().int().nonnegative(),
  seatPolicy: gauntletSeatPolicySchema,
  /** Null for packs registered before bracket gating existed (DB-only rows). */
  bracket: z.number().int().min(1).max(5).nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  /** True when the pack is registered in the local database. */
  registered: z.boolean(),
});

export const gauntletPacksListReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('gauntlet-packs-list'),
  ok: z.boolean(),
  packs: z.array(gauntletPackSummarySchema),
  warnings: z.array(z.string()),
});

export const gauntletDoctorEngineSchema = z.strictObject({
  home: z.string().min(1).nullable(),
  jar: z.string().min(1).nullable(),
  build: z.string().min(1).nullable(),
  probe: z.enum(['ok', 'unavailable', 'failed']),
  detail: z.string().nullable(),
  /** Engine card-database size from the deep probe (null when not probed). */
  cardFiles: z.number().int().nonnegative().nullable(),
});

export const gauntletDoctorReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('gauntlet-doctor'),
  ok: z.boolean(),
  enabled: z.boolean(),
  engine: gauntletDoctorEngineSchema,
  packsDir: z.string().min(1),
  registeredPacks: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

export const gauntletArchetypeSummarySchema = z.strictObject({
  archetype: gauntletArchetypeSchema,
  requested: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  draws: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  wallMs: z.number().int().nonnegative(),
});

export const standingTallySchema = z.strictObject({
  /** Scheduled slots (focal) or natural appearances in other pods (opponent). */
  games: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  draws: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
});

/** Provenance identity of one tally/standing/matchup partition: rows
 * never pool across a difference in any field, and null never pools with
 * a value. On standings rows these fields name the producing focal cohort
 * (labeled by `provenancePerspective`), never an opponent deck's own
 * tested identity. */
export const evidenceProvenanceSchema = {
  /** certified | historical_pilot; null when the run predates the column. */
  evidenceClass: z.string().nullable(),
  /** Compatibility identity; null for legacy trials. */
  compatibilityKey: z.string().nullable(),
  packId: z.string().nullable(),
  /** Exact tested focal revision; null when the row predates recording. */
  focalRevisionId: z.string().nullable(),
  focalFunctionalHash: z.string().nullable(),
  engineBuild: z.string().nullable(),
  adapterVersion: z.string().nullable(),
  /** Seat-schedule era of the producing run; null for legacy rows. */
  scheduleVersion: z.string().nullable(),
  pilotProfile: z.string().nullable(),
  pilotMc: z.string().nullable(),
};

export const deckStandingSchema = z.strictObject({
  ...evidenceProvenanceSchema,
  /** The pack the producing cohort played in (always known). */
  packId: z.string().min(1),
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  collectionMode: gauntletEffectiveCollectionModeSchema,
  /** Evidence from the deck's own benchmark runs. */
  focal: standingTallySchema,
  /** Evidence from riding in other decks' benchmark pods; never merged into focal. */
  opponent: standingTallySchema,
  /**
   * Marks what the provenance fields identify: the producing focal cohort
   * that actually played the recorded games. On opponent rows this is the
   * producing focal cohort's tested revision/runtime/pilot era — never
   * the opponent deck's own tested revision or qualification.
   */
  provenancePerspective: z.literal('producing-focal-cohort'),
});

// The existing benchmark/experiment ledgers contain reference evidence only.
export const gauntletReferenceLeagueSchema = z.literal('reference');

export const gauntletStandingsReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_STANDINGS_REPORT_VERSION),
  command: z.literal('gauntlet-standings'),
  league: gauntletReferenceLeagueSchema,
  ok: z.boolean(),
  standings: z.array(deckStandingSchema),
  filters: z.strictObject({
    packId: z.string().nullable(),
    pilotProfile: z.string().nullable(),
    revisionId: z.string().nullable(),
    collectionMode: gauntletEffectiveCollectionModeSchema.nullable(),
    sort: z.enum(['rate', 'sample', 'name']),
  }),
  warnings: z.array(z.string()),
  /** Trials recorded without a seat-schedule version (legacy pilot rows). */
  legacyTrials: z.number().int().nonnegative(),
  /** Trials recorded under a seat-schedule version (certified rows). */
  certifiedTrials: z.number().int().nonnegative(),
  /** Legacy trials flagged suspect_engine_clock (near-cap durations under
   * the pre-classification parser); a subset of the legacy count. Derived
   * nonmutatively for cold rows whose sweep has not run. */
  suspectTrials: z.number().int().nonnegative(),
});

export const deckMatchupSchema = z.strictObject({
  /** Deck id occupying another seat in the focal deck's pods. */
  opponentDeckId: z.string().min(1),
  /**
   * Opponent-seat exposures: one per occupied opponent seat per focal
   * trial. Repeated opponents contribute multiple exposures, so this
   * count is exposures, not whole games, and never the opponent's own
   * focal record.
   */
  games: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  draws: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  /** Recorded errors (including defensive raw global losses) as error
   * exposures; never merged into natural losses. */
  errors: z.number().int().nonnegative(),
  ...evidenceProvenanceSchema,
  /** Display name resolved by the CLI. */
  opponentDeckName: z.string().min(1),
  /** Stable unit label: every counted row is an opponent-seat exposure. */
  unit: z.literal('opponent-seat-exposures'),
});

const coverageCount = z.number().int().nonnegative();
const coverageRate = z.number().min(0).max(1).nullable();
/** One planned cohort's lifecycle/outcome counts (overall/scenario/seat). */
const gauntletSlotCoverageSchema = z.strictObject({
  planned: coverageCount,
  wins: coverageCount,
  losses: coverageCount,
  draws: coverageCount,
  timeouts: coverageCount,
  errors: coverageCount,
  failed: coverageCount,
  pending: coverageCount,
  leased: coverageCount,
  /** Planned slots with no recorded row: never silently dropped. */
  absentRows: coverageCount,
  /** Planned slots without a natural outcome (bound numerator). */
  missingOutcomes: coverageCount,
  /** K = wins + losses + draws. */
  naturalCompletions: coverageCount,
  /** Observed wins / naturalCompletions; null when K = 0. */
  observedWinRate: coverageRate,
  /**
   * Sensitivity bounds W/N .. (W+N-K)/N over the planned allocation;
   * null when N = 0. Not a confidence interval.
   */
  missingOutcomeBounds: z
    .strictObject({ lower: z.number().min(0).max(1), upper: z.number().min(0).max(1) })
    .nullable(),
  unit: z.literal('planned-slots'),
});

/** Per-experiment coverage: totals always equal the scenario/seat sums. */
export const gauntletSlotCoverageBlockSchema = z.strictObject({
  totals: gauntletSlotCoverageSchema,
  scenarios: z.array(
    z.strictObject({
      scenarioId: z.string().min(1),
      coverage: gauntletSlotCoverageSchema,
      seats: z.array(
        z.strictObject({
          focalSeat: z.number().int().min(1).max(4),
          coverage: gauntletSlotCoverageSchema,
        }),
      ),
    }),
  ),
});

export const deckEvidenceExperimentSchema = z.strictObject({
  experimentId: z.string().min(1),
  experimentKey: z.string().min(1),
  status: z.string().min(1),
  priority: z.number().int(),
  targetGamesPerArchetype: z.number().int().positive(),
  packId: z.string().min(1),
  /** Digest the experiment's recorded slots were played against. */
  packDigest: z.string().min(1),
  /** Exact tested focal revision: old evidence stays labeled by what was tested. */
  focalRevisionId: z.string().nullable(),
  focalFunctionalHash: z.string().min(1),
  engineBuild: z.string().min(1),
  seatPolicy: z.string().min(1),
  timeLimitPerGameMs: z.number().int().positive().nullable(),
  adapterVersion: z.string().min(1),
  pilotProfile: z.string().min(1),
  pilotMc: z.string().min(1),
  /** Effective collection mode of this experiment (see status schemas). */
  collectionMode: gauntletEffectiveCollectionModeSchema,
  rulesetId: z.string().min(1),
  rulesetStatus: z.string().min(1),
  slotsPending: z.number().int().nonnegative(),
  slotsLeased: z.number().int().nonnegative(),
  slotsResolved: z.number().int().nonnegative(),
  slotsFailed: z.number().int().nonnegative(),
  /**
   * Planned-versus-natural coverage over the experiment's registered
   * pack scenarios; null when the registered pack no longer matches the
   * experiment's recorded digest/scenarios (unknown, not zero).
   */
  coverage: gauntletSlotCoverageBlockSchema.nullable(),
});

export const gauntletEvidenceReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_EVIDENCE_REPORT_VERSION),
  command: z.literal('gauntlet-evidence'),
  league: gauntletReferenceLeagueSchema,
  ok: z.boolean(),
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  /** The deck's current revision; tallies stay labeled by their tested revision. */
  currentRevisionId: z.string().nullable(),
  /**
   * Focal tallies partitioned by evidence class, compatibility key and
   * the rest of their available provenance. Rows never merge across
   * provenance, and legacy null-key rows with different known
   * provenance stay separate instead of pooling.
   */
  tallies: z.array(
    z.strictObject({
      ...evidenceProvenanceSchema,
      games: z.number().int().nonnegative(),
      wins: z.number().int().nonnegative(),
      losses: z.number().int().nonnegative(),
      draws: z.number().int().nonnegative(),
      timeouts: z.number().int().nonnegative(),
      errors: z.number().int().nonnegative(),
      /** K = wins + losses + draws: the natural denominator. */
      naturalCompletions: z.number().int().nonnegative(),
      /** Observed wins / naturalCompletions; null when K = 0. */
      observedWinRate: z.number().min(0).max(1).nullable(),
      /**
       * Pooled trial tallies have no single planned allocation, so this
       * stays null and bounds stay unavailable rather than manufacturing
       * an N; planned bounds live per experiment coverage.
       */
      plannedAllocation: z.null(),
      missingOutcomeBounds: z.null(),
      /** Every counted row is one focal game/trial. */
      unit: z.literal('focal-trials'),
    }),
  ),
  /** Focal-perspective matchup outcomes per opponent deck. */
  matchups: z.array(deckMatchupSchema),
  /** Durable experiments behind this deck: remaining work + compatibility. */
  experiments: z.array(deckEvidenceExperimentSchema),
  warnings: z.array(z.string()),
});

const gauntletQueueMetrics = {
  total: z.number().int().nonnegative(),
  pending: z.number().int().nonnegative(),
  leased: z.number().int().nonnegative(),
  resolved: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  /** Resolved timeouts; resolved errors and failed retry-budget rows stay separate. */
  censored: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
  resolvedLastHour: z.number().int().nonnegative(),
  /** Materialized pending + leased slots in active experiments only. */
  activeRemaining: z.number().int().nonnegative(),
  etaHours: z.number().nonnegative().nullable(),
};

/** One row of the experiment status list: durable slot ledger counts. */
export const gauntletStatusSummarySchema = z.strictObject({
  experimentId: z.string().min(1),
  /** Resolved display name; null when the experiment has no focal deck. */
  deckName: z.string().min(1).nullable(),
  packId: z.string().min(1),
  status: z.string().min(1),
  /**
   * Effective collection mode (qualified / exploratory / ledger-era /
   * unknown), derived nonmutatively from the recorded mode: exploration
   * stays visible as preliminary in later reports and ledger-era history
   * is never presented as qualification.
   */
  collectionMode: gauntletEffectiveCollectionModeSchema,
  priority: z.number().int(),
  target: z.number().int().positive(),
  deckId: z.string().nullable(),
  revisionId: z.string().nullable(),
  pilotProfile: z.string(),
  pilotMc: z.string(),
  ...gauntletQueueMetrics,
});

export const gauntletStatusListReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_STATUS_LIST_REPORT_VERSION),
  command: z.literal('gauntlet-status'),
  league: gauntletReferenceLeagueSchema,
  ok: z.literal(true),
  throughputWindowMinutes: z.literal(60),
  queue: z.strictObject(gauntletQueueMetrics),
  decks: z.array(
    z.strictObject({
      deckId: z.string().nullable(),
      deckName: z.string().nullable(),
      ...gauntletQueueMetrics,
    }),
  ),
  experiments: z.array(gauntletStatusSummarySchema),
  warnings: z.array(z.string()),
});

export const gauntletQueueControlReportSchema = z.strictObject({
  schemaVersion: z.literal(1),
  command: z.enum([
    'gauntlet-pause',
    'gauntlet-resume',
    'gauntlet-cancel',
    'gauntlet-prioritize',
    'gauntlet-extend',
  ]),
  ok: z.literal(true),
  experimentId: z.string().min(1),
  status: z.enum(['active', 'paused', 'canceled']),
  targetGamesPerScenario: z.number().int().positive(),
  addedSlots: z.number().int().nonnegative(),
});

export const gauntletStatusDetailReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_STATUS_REPORT_VERSION),
  command: z.literal('gauntlet-status'),
  league: gauntletReferenceLeagueSchema,
  ok: z.literal(true),
  experimentId: z.string().min(1),
  deckId: z.string().min(1).nullable(),
  packId: z.string().min(1),
  experimentKey: z.string().min(1),
  status: z.string().min(1),
  /** Effective collection mode of this experiment (see the list schema). */
  collectionMode: gauntletEffectiveCollectionModeSchema,
  targetGamesPerArchetype: z.number().int().positive(),
  /**
   * Verified registered scenario count of the experiment's frozen plan.
   * Null means the plan could not be verified (the registered pack no
   * longer matches the recorded digest/seat policy/scenario set) — the
   * count is unknown, never guessed from materialized rows. Scenarios
   * with zero materialized rows still count.
   */
  scenarios: z.number().int().positive().nullable(),
  /** Materialized ledger row counts per state: rows that exist, never the
   * planned allocation. Planned-versus-natural accounting lives in the
   * verified `coverage` block. */
  slots: z.strictObject({
    total: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    leased: z.number().int().nonnegative(),
    resolved: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
  }),
  /**
   * Planned-versus-natural coverage over the experiment's registered pack
   * scenarios, derived from the same shared reducer as evidence. Null
   * when the plan could not be verified (unknown, not zero); totals
   * always equal the scenario/seat sums and planned, materialized,
   * natural and absent rows stay distinct even when an entire scenario
   * has no rows.
   */
  coverage: gauntletSlotCoverageBlockSchema.nullable(),
  /**
   * Resolved slots from the focal deck's perspective: the recorded focal
   * outcome is authoritative, a global win resolves from the winner seat
   * versus the scheduled focal seat, raw global `loss` stays a recorded
   * error under existing ledger semantics, and unprovable provenance is a
   * conservative error — never a natural loss or completion.
   */
  outcomes: z.strictObject({
    wins: z.number().int().nonnegative(),
    losses: z.number().int().nonnegative(),
    draws: z.number().int().nonnegative(),
    timeouts: z.number().int().nonnegative(),
    errors: z.number().int().nonnegative(),
  }),
  /** Resolved slot counts per (scenario, focal seat). */
  seatCoverage: z.array(
    z.strictObject({
      scenarioId: z.string().min(1),
      focalSeat: z.number().int().positive(),
      resolved: z.number().int().nonnegative(),
    }),
  ),
  throughputWindowMinutes: z.literal(60),
  resolvedLastHour: z.number().int().nonnegative(),
  etaHours: z.number().nullable(),
  warnings: z.array(z.string()),
});

export const gauntletBenchmarkReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_BENCHMARK_REPORT_VERSION),
  command: z.literal('gauntlet-benchmark'),
  league: gauntletReferenceLeagueSchema,
  ok: z.boolean(),
  status: z.enum(['complete', 'partial', 'failed']),
  runId: z.string().min(1),
  packId: z.string().min(1),
  /** The pack's target Commander bracket (echoed from the manifest). */
  bracket: z.number().int().min(1).max(5),
  focalDeckId: z.string().min(1),
  engineBuild: z.string().min(1),
  configDigest: z.string().min(1),
  gamesPerArchetype: z.number().int().positive(),
  archetypes: z.array(gauntletArchetypeSummarySchema),
  wallMs: z.number().int().nonnegative(),
  warnings: z.array(z.string()),
});

const slotCount = z.number().int().nonnegative();
const proportion = z.number().min(0).max(1);
const gauntletComparisonCoverageSchema = z.strictObject({
  planned: slotCount,
  wins: slotCount,
  losses: slotCount,
  draws: slotCount,
  timeouts: slotCount,
  errors: slotCount,
  failed: slotCount,
  pending: slotCount,
  leased: slotCount,
  missing: slotCount,
  naturalCompletions: slotCount,
  observedWinRate: proportion.nullable(),
  /** Best/worst possible rates across the allocation, not a confidence interval. */
  missingOutcomeBounds: z.strictObject({ lower: proportion, upper: proportion }),
});

const gauntletComparisonArmSchema = z.strictObject({
  experimentId: z.string(),
  experimentKey: z.string(),
  pilotProfile: z.string(),
  pilotMc: z.string(),
  coverage: gauntletComparisonCoverageSchema,
  scenarios: z.array(
    z.strictObject({
      scenarioId: z.string(),
      slug: z.string(),
      coverage: gauntletComparisonCoverageSchema,
      seats: z.array(
        z.strictObject({
          focalSeat: z.number().int().min(1).max(4),
          coverage: gauntletComparisonCoverageSchema,
        }),
      ),
    }),
  ),
});

export const gauntletCompareReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_COMPARE_REPORT_VERSION),
  command: z.literal('gauntlet-compare'),
  league: gauntletReferenceLeagueSchema,
  ok: z.literal(true),
  gamesPerScenario: z.number().int().positive().multipleOf(24),
  packId: z.string(),
  packDigest: z.string(),
  focalDeckId: z.string(),
  focalRevisionId: z.string(),
  focalFunctionalHash: z.string(),
  engineBuild: z.string(),
  adapterVersion: z.string(),
  seatPolicy: z.literal('trial-balanced-24-v2'),
  timeLimitPerGameMs: z.number().int().positive().nullable(),
  rulesProfile: z.record(z.string(), z.unknown()),
  baseline: gauntletComparisonArmSchema,
  candidate: gauntletComparisonArmSchema,
  /** Candidate minus baseline, descriptive only; no pairing by trial index. */
  observedWinRateDelta: z.number().min(-1).max(1).nullable(),
  conditionalOnCompletion: z.boolean(),
});

const gauntletRevisionComparisonArmSchema = gauntletComparisonArmSchema.extend({
  focalRevisionId: z.string().min(1),
  focalFunctionalHash: z.string().min(1),
  clearsNaturalCoverageGate: z.boolean(),
});

export const gauntletRevisionCompareReportSchema = gauntletCompareReportSchema
  .omit({ focalRevisionId: true, focalFunctionalHash: true })
  .extend({
    command: z.literal('gauntlet-compare-revisions'),
    baseline: gauntletRevisionComparisonArmSchema,
    candidate: gauntletRevisionComparisonArmSchema,
    collectionMode: z.enum(['qualified', 'exploratory']),
    recipesDigest: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    minimumNaturalCompletionRate: z.literal(0.95),
    opponentsByScenario: z.array(
      z.strictObject({
        scenarioId: z.string().min(1),
        opponents: gauntletScenarioManifestSchema.shape.opponents,
      }),
    ),
    functional: deckDiffReportSchema.shape.functional,
  });

export type GauntletRevisionCompareReport = z.infer<typeof gauntletRevisionCompareReportSchema>;

export type GauntletSlotCoverage = z.infer<typeof gauntletSlotCoverageSchema>;
export type GauntletSlotCoverageBlock = z.infer<typeof gauntletSlotCoverageBlockSchema>;
export type EvidenceProvenance = z.infer<typeof evidenceProvenanceSchema>;
export type EvidenceTallyRow = z.infer<typeof gauntletEvidenceReportSchema>['tallies'][number];
