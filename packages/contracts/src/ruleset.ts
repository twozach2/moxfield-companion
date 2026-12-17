import { z } from 'zod';

/**
 * Reviewed Commander ruleset files (PLAN.md §10.1).
 * Rulesets are versioned data files keyed by effective date, stored under
 * `rulesets/` and loaded at runtime; policy never lives in engine code.
 */
export const RULESET_SCHEMA_VERSION = 1;

const ORACLE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const rulesetStatusSchema = z.enum(['draft', 'reviewed']);

/** The five official Game Changer categories (December 14, 2026 update). */
export const gameChangerCategorySchema = z.enum([
  'disruption',
  'tutors',
  'resource_advantage',
  'permanent_fast_mana',
  'combo_pieces',
]);

export const rulesetCardSchema = z.strictObject({
  name: z.string().min(1),
  oracleId: z.string().regex(ORACLE_ID_PATTERN),
  /** Null for pre-category rulesets and for play-pattern seed data. */
  category: gameChangerCategorySchema.nullable(),
});

export const banScopeSchema = z.enum(['everywhere', 'companion']);

export const bannedCardSchema = z.strictObject({
  name: z.string().min(1),
  oracleId: z.string().regex(ORACLE_ID_PATTERN),
  /** `companion` = banned as a companion only (e.g. Lutri); legal in the 99. */
  scope: banScopeSchema,
});

export const categoryBanSchema = z.strictObject({
  pattern: z.enum(['conspiracy', 'ante', 'offensive']),
  note: z.string().min(1),
});

export const quantityExceptionSchema = z.strictObject({
  name: z.string().min(1),
  oracleId: z.string().regex(ORACLE_ID_PATTERN),
  /** Null = any number of copies ("a deck can have any number of …"). */
  maxCopies: z.number().int().positive().nullable(),
});

export const bracketRuleSchema = z.strictObject({
  /** Official label (e.g. "Clash"); null when the historical name is not verified. */
  name: z.string().min(1).nullable(),
  maxGameChangers: z.number().int().nonnegative().nullable(),
  maxPermanentFastManaGameChangers: z.number().int().nonnegative().nullable(),
  twoCardCombos: z.enum(['barred', 'barred-before-turn-six', 'allowed']),
  /**
   * Extra turns are intent-based ("do you intend to take more than one
   * additional turn?"); the engine applies the >1 extra-turn-card heuristic
   * as a review flag, never as a legality verdict.
   */
  extraTurns: z.enum(['barred', 'single-intent-only', 'no-chaining', 'allowed']),
  massLandDenial: z.enum(['barred', 'allowed']),
});

export const playPatternDataSchema = z.strictObject({
  extraTurns: z.array(rulesetCardSchema),
  massLandDenial: z.array(rulesetCardSchema),
  twoCardCombos: z.array(
    z.strictObject({ cards: z.tuple([rulesetCardSchema, rulesetCardSchema]) }),
  ),
});

export const rulesetFileSchema = z.strictObject({
  schemaVersion: z.literal(RULESET_SCHEMA_VERSION),
  id: z.string().regex(/^[a-z0-9-]+$/),
  format: z.string().min(1),
  effectiveDate: z.string().regex(DATE_PATTERN),
  status: rulesetStatusSchema,
  sources: z.array(z.url()),
  reviewer: z.string().min(1).nullable(),
  reviewedAt: z.iso.datetime({ offset: true }).nullable(),
  /** Keyed by bracket number "1".."5"; all five must be present. */
  brackets: z.record(z.enum(['1', '2', '3', '4', '5']), bracketRuleSchema),
  gameChangers: z.array(rulesetCardSchema),
  banned: z.array(bannedCardSchema),
  companionOnlyBans: z.array(bannedCardSchema),
  categoryBans: z.array(categoryBanSchema),
  quantityExceptions: z.array(quantityExceptionSchema),
  playPatterns: playPatternDataSchema,
  /** Draft rulesets cannot back verified audit output (PLAN.md §10.1). */
  manualReviewRequired: z.boolean(),
  notes: z.string(),
  /** sha256 over the canonical serialization of the file with digest = "". */
  digest: z.string().regex(/^[0-9a-f]{64}$/),
});

export type RulesetFile = z.infer<typeof rulesetFileSchema>;
export type RulesetCard = z.infer<typeof rulesetCardSchema>;
export type BannedCard = z.infer<typeof bannedCardSchema>;
export type QuantityException = z.infer<typeof quantityExceptionSchema>;
export type BracketRule = z.infer<typeof bracketRuleSchema>;
export type PlayPatternData = z.infer<typeof playPatternDataSchema>;
export type GameChangerCategory = z.infer<typeof gameChangerCategorySchema>;
export type RulesetStatus = z.infer<typeof rulesetStatusSchema>;
