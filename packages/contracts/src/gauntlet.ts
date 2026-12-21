import { z } from 'zod';
import { REPORT_SCHEMA_VERSION } from './version.js';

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
  ]),
  outcome: z.enum(['win', 'loss', 'draw']),
  winnerSeat: z.number().int().min(0).max(4),
  turns: z.number().int().nonnegative(),
  oracleWin: z.boolean(),
  plans: z.array(z.string().min(1)).max(18),
  decisions: z.array(z.strictObject({ planId: z.string(), kind: z.string(), card: z.string() })),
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
  /** Scheduled slots (focal) or resolved games participated (opponent). */
  games: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  draws: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
});

export const deckStandingSchema = z.strictObject({
  packId: z.string().min(1),
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  /** Evidence from the deck's own benchmark runs. */
  focal: standingTallySchema,
  /** Evidence from riding in other decks' benchmark pods; never merged into focal. */
  opponent: standingTallySchema,
  /**
   * Allocation-independent compatibility identity of the runs behind this
   * row (engine build, rules profile, seat policy, adapter version); null
   * for legacy trials recorded before the key existed. Rows never merge
   * across different keys.
   */
  compatibilityKey: z.string().nullable(),
  /** certified | historical_pilot; null when the run predates the column. */
  evidenceClass: z.string().nullable(),
});

export const gauntletStandingsReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('gauntlet-standings'),
  ok: z.boolean(),
  standings: z.array(deckStandingSchema),
  warnings: z.array(z.string()),
});

export const deckMatchupSchema = z.strictObject({
  /** Deck id occupying another seat in the focal deck's pods. */
  opponentDeckId: z.string().min(1),
  games: z.number().int().nonnegative(),
  wins: z.number().int().nonnegative(),
  losses: z.number().int().nonnegative(),
  draws: z.number().int().nonnegative(),
  timeouts: z.number().int().nonnegative(),
  /** Evidence-class partition of these games; rows never merge across. */
  evidenceClass: z.string().nullable(),
  compatibilityKey: z.string().nullable(),
  /** Display name resolved by the CLI. */
  opponentDeckName: z.string().min(1),
});

export const deckEvidenceExperimentSchema = z.strictObject({
  experimentId: z.string().min(1),
  experimentKey: z.string().min(1),
  status: z.string().min(1),
  priority: z.number().int(),
  targetGamesPerArchetype: z.number().int().positive(),
  packId: z.string().min(1),
  engineBuild: z.string().min(1),
  seatPolicy: z.string().min(1),
  timeLimitPerGameMs: z.number().int().positive().nullable(),
  adapterVersion: z.string().min(1),
  rulesetId: z.string().min(1),
  rulesetStatus: z.string().min(1),
  slotsPending: z.number().int().nonnegative(),
  slotsLeased: z.number().int().nonnegative(),
  slotsResolved: z.number().int().nonnegative(),
  slotsFailed: z.number().int().nonnegative(),
});

export const gauntletEvidenceReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('gauntlet-evidence'),
  ok: z.boolean(),
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  /** Focal tallies partitioned by evidence class and compatibility key. */
  tallies: z.array(
    z.strictObject({
      evidenceClass: z.string().nullable(),
      compatibilityKey: z.string().nullable(),
      games: z.number().int().nonnegative(),
      wins: z.number().int().nonnegative(),
      losses: z.number().int().nonnegative(),
      draws: z.number().int().nonnegative(),
      timeouts: z.number().int().nonnegative(),
      errors: z.number().int().nonnegative(),
    }),
  ),
  /** Focal-perspective matchup outcomes per opponent deck. */
  matchups: z.array(deckMatchupSchema),
  /** Durable experiments behind this deck: remaining work + compatibility. */
  experiments: z.array(deckEvidenceExperimentSchema),
  warnings: z.array(z.string()),
});

export const gauntletBenchmarkReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('gauntlet-benchmark'),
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
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('gauntlet-compare'),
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
