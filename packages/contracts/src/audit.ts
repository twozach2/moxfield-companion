import { z } from 'zod';
import { REPORT_SCHEMA_VERSION } from './version.js';
import { boardSchema } from './normalized.js';
import { gameChangerCategorySchema } from './ruleset.js';

/**
 * Audit report contract (PLAN.md §10.2). The numeric bracket fit, the
 * play-pattern review requirement, the format-legality verdict and the data
 * confidence are separate fields: a numeric pass is never presented as a
 * social/power-level claim (R05/R06).
 */
export const COLOR_LETTERS = ['W', 'U', 'B', 'R', 'G'] as const;
export const colorLetterSchema = z.enum(COLOR_LETTERS);

/** Per-check outcome; `unknown` keeps unresolved inputs from ever passing. */
export const auditOutcomeSchema = z.enum(['pass', 'fail', 'unknown']);

/** Data confidence for the whole audit (stage 1). */
export const auditConfidenceSchema = z.enum(['complete', 'partial', 'unknown']);

export const auditCardRefSchema = z.strictObject({
  name: z.string().min(1).nullable(),
  rawName: z.string().min(1).nullable(),
  oracleId: z.string().min(1).nullable(),
  board: boardSchema,
  quantity: z.number().int().positive(),
});

export const auditIssueSchema = z.strictObject({
  code: z.string().min(1),
  message: z.string().min(1),
  cards: z.array(auditCardRefSchema),
});

export const auditGameChangerEntrySchema = z.strictObject({
  name: z.string().min(1),
  oracleId: z.string().min(1),
  category: gameChangerCategorySchema.nullable(),
  board: boardSchema,
  quantity: z.number().int().positive(),
  rulesetId: z.string().min(1),
});

export const auditCommanderSchema = z.strictObject({
  name: z.string().min(1).nullable(),
  oracleId: z.string().min(1).nullable(),
  colorIdentity: z.array(colorLetterSchema).nullable(),
  issues: z.array(auditIssueSchema),
});

export const auditColorViolationSchema = z.strictObject({
  card: auditCardRefSchema,
  cardColors: z.array(colorLetterSchema),
  identityColors: z.array(colorLetterSchema),
});

export const auditNumericBracketFitSchema = z.strictObject({
  /** Null when neither the deck nor the invocation names a numeric bracket. */
  bracket: z.number().int().min(1).max(5).nullable(),
  outcome: auditOutcomeSchema,
  reasons: z.array(z.string()),
});

export const auditPlayPatternFlagSchema = z.strictObject({
  pattern: z.enum(['two_card_combo', 'extra_turns', 'mass_land_denial', 'lock']),
  cards: z.array(auditCardRefSchema),
  detail: z.string().min(1),
});

export const auditReportSchema = z.strictObject({
  schemaVersion: z.literal(REPORT_SCHEMA_VERSION),
  command: z.literal('audit'),
  /**
   * True only when every deterministic check passed and the audit is
   * complete. Play-pattern review requirements do not flip `ok` (R06); an
   * incomplete audit is never ok (D10).
   */
  ok: z.boolean(),
  deckId: z.string().min(1),
  deckName: z.string().min(1),
  revisionId: z.string().min(1).nullable(),
  revisionObservedAt: z.iso.datetime({ offset: true }).nullable(),
  rulesetId: z.string().min(1),
  rulesetEffectiveDate: z.string().min(1),
  rulesetStatus: z.string().min(1),
  rulesetDigest: z.string().min(1),
  catalogVersion: z.string().min(1).nullable(),
  auditEngineVersion: z.string().min(1),
  confidence: auditConfidenceSchema,
  /** False when the deck format is unknown or mappings are incomplete (D10). */
  auditComplete: z.boolean(),
  formatLegality: auditOutcomeSchema,
  commanders: z.array(auditCommanderSchema),
  deckSize: z.strictObject({
    /** Commanders plus mainboard quantity (PLAN.md §9.1). */
    count: z.number().int().nonnegative(),
    expected: z.number().int().positive(),
    outcome: auditOutcomeSchema,
  }),
  singletonViolations: z.array(auditIssueSchema),
  colorIdentity: z.strictObject({
    colors: z.array(colorLetterSchema).nullable(),
    violations: z.array(auditColorViolationSchema),
  }),
  banViolations: z.array(auditIssueSchema),
  companionIssue: auditIssueSchema.nullable(),
  gameChangers: z.strictObject({
    /** Distinct Game Changer identities across commanders and mainboard. */
    count: z.number().int().nonnegative(),
    permanentFastManaCount: z.number().int().nonnegative(),
    entries: z.array(auditGameChangerEntrySchema),
  }),
  numericBracketFit: auditNumericBracketFitSchema,
  playPatternReview: z.enum(['required', 'not_required', 'unknown']),
  playPatternFlags: z.array(auditPlayPatternFlagSchema),
  /** User-asserted labels are echoed, never rewritten (R05). */
  declaredBracket: z.number().int().min(1).max(5).nullable(),
  sourceBracketEstimate: z.number().int().min(1).max(5).nullable(),
  unresolvedCards: z.array(
    z.strictObject({
      rawName: z.string().min(1),
      quantity: z.number().int().positive(),
      board: boardSchema,
    }),
  ),
  warnings: z.array(z.string()),
});

export type AuditCardRef = z.infer<typeof auditCardRefSchema>;
export type AuditIssue = z.infer<typeof auditIssueSchema>;
export type AuditCommander = z.infer<typeof auditCommanderSchema>;
export type AuditGameChangerEntry = z.infer<typeof auditGameChangerEntrySchema>;
export type AuditColorViolation = z.infer<typeof auditColorViolationSchema>;
export type AuditNumericBracketFit = z.infer<typeof auditNumericBracketFitSchema>;
export type AuditPlayPatternFlag = z.infer<typeof auditPlayPatternFlagSchema>;
export type AuditReport = z.infer<typeof auditReportSchema>;
export type AuditOutcome = z.infer<typeof auditOutcomeSchema>;
export type AuditConfidence = z.infer<typeof auditConfidenceSchema>;
export type ColorLetter = z.infer<typeof colorLetterSchema>;
