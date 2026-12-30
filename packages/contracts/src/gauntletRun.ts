import { z } from 'zod';
import { gauntletReferenceLeagueSchema } from './gauntlet.js';
import {
  deckReadinessPodConditionSchema,
  deckReadinessRecordSchema,
  gauntletReadinessBlockerSchema,
  gauntletReadinessStatusSchema,
} from './gauntletReadiness.js';
import { GAUNTLET_RUN_PREVIEW_REPORT_VERSION } from './version.js';

/**
 * Run preview and collection-mode contracts (qualification milestone,
 * VAL-QUAL-012): the read-only `gauntlet preview` report and the explicit
 * qualified-versus-exploratory collection vocabulary shared by preview,
 * enqueue and later reports.
 *
 * Preview is nonmutating: it opens the archive through the genuine
 * read-only boundary, never enqueues, never reviews, never starts the
 * engine, and exposes the exact planned work (focal/opponent exact
 * identities, pack, launcher/policy/recipe, plan lines, readiness
 * blockers, mirror/bracket/pod assumptions, watchdog and requested
 * allocation). Estimates appear only when measured throughput exists.
 * Qualified admission rechecks requested-pod conditions, runtime and
 * custom-binding identities against the actual pod before any work
 * commits; exploration stays explicitly preliminary and never bypasses
 * the legality/privacy/runtime/valid-binding fences.
 */

/** Explicit collection mode requested at enqueue time. */
export const gauntletCollectionModeSchema = z.enum(['qualified', 'exploratory']);
export type GauntletCollectionMode = z.infer<typeof gauntletCollectionModeSchema>;

/** One opponent deck pinned by the pack at its exact revision snapshot. */
export const gauntletRunPreviewOpponentSchema = z.strictObject({
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  revisionId: z.string().min(1),
  functionalHash: z.string().min(1),
});
export type GauntletRunPreviewOpponent = z.infer<typeof gauntletRunPreviewOpponentSchema>;

/** The frozen pack a previewed collection would play against. */
export const gauntletRunPreviewPackSchema = z.strictObject({
  packId: z.string().min(1),
  name: z.string().min(1),
  digest: z.string().min(1),
  bracket: z.number().int().min(1).max(5),
  seatPolicy: z.string().min(1),
  scenarioCount: z.number().int().positive(),
  scenarioSlugs: z.array(z.string().min(1)),
});
export type GauntletRunPreviewPack = z.infer<typeof gauntletRunPreviewPackSchema>;

/**
 * Launcher/policy/recipe identities the collection would run under.
 * Opponent seats always play the engine's default stock-era pilot; there
 * is no all-seat custom execution and no silent substitution.
 */
export const gauntletRunPreviewPilotSchema = z.strictObject({
  /** `default` (no focal flags), `stock` or `custom` (focal launcher). */
  focalArm: z.enum(['default', 'stock', 'custom']),
  /**
   * The full adapter/runtime era digest. Null for focal-arm previews: that
   * digest hashes the entire pinned resource tree and is bound when the
   * collection enqueues, so preview carries the cheap launcher/recipes
   * file identities it can verify read-only instead.
   */
  adapterVersion: z.string().min(1).nullable(),
  pilotProfile: z.string().min(1),
  engineVersion: z.string().min(1),
  engineBuild: z.string().min(1),
  engineHome: z.string().min(1),
  launcherJar: z.string().min(1).nullable(),
  launcherSha256: z.string().min(1).nullable(),
  recipesFile: z.string().min(1).nullable(),
  recipesDigest: z.string().min(1).nullable(),
});
export type GauntletRunPreviewPilot = z.infer<typeof gauntletRunPreviewPilotSchema>;

/** Requested allocation plus the per-game adapter watchdog (never the
 * engine clock flag); planned slots are target × registered scenarios. */
export const gauntletRunPreviewAllocationSchema = z.strictObject({
  requestedGamesPerArchetype: z.number().int().positive(),
  targetGamesPerArchetype: z.number().int().positive(),
  scenarios: z.number().int().positive(),
  plannedSlots: z.number().int().positive(),
  watchdogTimeLimitPerGameMs: z.number().int().positive().nullable(),
});
export type GauntletRunPreviewAllocation = z.infer<typeof gauntletRunPreviewAllocationSchema>;

/** One reviewed plan line as the preview displays it. */
export const gauntletRunPreviewPlanLineSchema = z.strictObject({
  variantId: z.string().min(1),
  role: z.enum(['required', 'excluded', 'unreviewed', 'undecided']),
  capability: z.enum(['terminal', 'bounded']).nullable(),
  handlerFamily: z.string().min(1).nullable(),
  payoffFamily: z.string().min(1).nullable(),
  ambiguous: z.boolean(),
  /** Match state of the corresponding matched candidate; null when none. */
  matchState: z.string().min(1).nullable(),
  /** Number of real fixture citations the review line carries. */
  citedFixtures: z.number().int().nonnegative(),
});
export type GauntletRunPreviewPlanLine = z.infer<typeof gauntletRunPreviewPlanLineSchema>;

/** Admission verdict the preview computes for the requested mode. */
export const gauntletRunPreviewAdmissionSchema = z.strictObject({
  mode: gauntletCollectionModeSchema,
  admitted: z.boolean(),
  /**
   * The pod-resolved readiness status admission evaluated (the readiness
   * reducer's own decision rules with requested-pod conditions resolved
   * against the actual pack pod).
   */
  status: gauntletReadinessStatusSchema,
  blockers: z.array(gauntletReadinessBlockerSchema),
  /** Requested-pod conditions rechecked against the actual pack pod. */
  podConditions: z.array(deckReadinessPodConditionSchema),
});
export type GauntletRunPreviewAdmission = z.infer<typeof gauntletRunPreviewAdmissionSchema>;

/**
 * Throughput estimate. `measured` is true only when a prior experiment of
 * the same deck and pack actually resolved slots in the trailing hour;
 * there is no modeled or assumed rate.
 */
export const gauntletRunPreviewEstimateSchema = z.strictObject({
  measured: z.boolean(),
  /** Names the measured source (experiment id and observed rate). */
  basis: z.string().min(1).nullable(),
  measuredSlotsPerHour: z.number().nonnegative().nullable(),
  etaHours: z.number().nonnegative().nullable(),
});
export type GauntletRunPreviewEstimate = z.infer<typeof gauntletRunPreviewEstimateSchema>;

/** Per-focal-deck preview section. */
export const gauntletRunPreviewDeckSchema = z.strictObject({
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  revisionId: z.string().min(1).nullable(),
  functionalHash: z.string().min(1).nullable(),
  eligibility: z.strictObject({
    ok: z.boolean(),
    reason: z.string().min(1).nullable(),
  }),
  /**
   * Non-gating observations for this deck's collection (numeric-bracket
   * skew warnings, binding disclosures): surfaced, never silently dropped.
   */
  warnings: z.array(z.string().min(1)),
  /** The full readiness record, exactly as `gauntlet readiness` derives it. */
  readiness: deckReadinessRecordSchema,
  planLines: z.array(gauntletRunPreviewPlanLineSchema),
  /** Scenario slugs whose pinned opponents include this focal deck. */
  mirrorScenarios: z.array(z.string().min(1)),
  /**
   * The combined verdict the enqueue command would reach for this deck
   * under the requested mode: every known refusal condition (disabled
   * gate, eligibility failure, unreproducible opponent snapshot, recipe
   * binding refusal, qualified admission blockers) folded into one
   * would-it-commit-work answer, not just the pure admission verdict.
   */
  collection: z.strictObject({
    /** enqueue would create or extend work for this deck. */
    enqueuesWork: z.boolean(),
    /** Every refusal condition enqueue would hit, in deterministic order. */
    refusalReasons: z.array(z.string().min(1)),
  }),
  admission: gauntletRunPreviewAdmissionSchema,
  estimate: gauntletRunPreviewEstimateSchema,
});
export type GauntletRunPreviewDeck = z.infer<typeof gauntletRunPreviewDeckSchema>;

export const gauntletRunPreviewReportSchema = z.strictObject({
  schemaVersion: z.literal(GAUNTLET_RUN_PREVIEW_REPORT_VERSION),
  command: z.literal('gauntlet-run-preview'),
  league: gauntletReferenceLeagueSchema,
  ok: z.literal(true),
  mode: gauntletCollectionModeSchema,
  scope: z.enum(['deck', 'all']),
  pack: gauntletRunPreviewPackSchema,
  allocation: gauntletRunPreviewAllocationSchema,
  pilot: gauntletRunPreviewPilotSchema,
  opponents: z.array(gauntletRunPreviewOpponentSchema),
  decks: z.array(gauntletRunPreviewDeckSchema),
  warnings: z.array(z.string().min(1)),
});
export type GauntletRunPreviewReport = z.infer<typeof gauntletRunPreviewReportSchema>;
